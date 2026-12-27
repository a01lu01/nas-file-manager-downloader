import { useEffect, useMemo, useState } from 'react';
import { CalendarRange, Play, RefreshCw, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  Empty,
  ErrorMessage,
  NoticeBanner,
  RefreshButton,
  StatusBadge,
} from '../components/Controls';
import { DateRangeFields, TimezoneField } from '../components/DateRangeFields';
import { emptyRange, rangeIssue } from '../utils/dateRange';
import { Modal } from '../components/Modal';
import { useI18n } from '../i18n';
import type {
  ChannelFilter,
  AccountSource,
  SiteKey,
  TaskEntryInput,
  TaskStatus,
  TaskSummary,
} from '../types';
import { formatShortTime, formatTimestamp } from '../utils/format';
import { useForegroundPolling, useLatestRequest } from '../utils/polling';
import { accountRange, accountUpdates } from '../utils/gallery';
import { boundedPage } from '../utils/requests';
import { SaveTarget, TaskSource, TaskTable } from '../components/TaskCells';
import { Tabs } from '../components/Tabs';
import { TaskProgress } from '../components/TaskProgress';
import { useSites } from '../site-context';
import { visibleSites } from '../utils/sites';

type HistoryTab = 'tasks' | 'accounts';

interface HistoryPageProps {
  initialBatchId?: string | null;
  galleryEnabled: boolean;
  filesEnabled?: boolean;
  siteCounts?: Record<SiteKey, number>;
  onClearInitialBatch: () => void;
  onOpenDetail: (taskId: string) => void;
}

const ALL_STATUSES: TaskStatus[] = [
  'running',
  'pending',
  'cooling_down',
  'paused',
  'completed',
  'failed',
  'cancelled',
];

export function HistoryPage({
  initialBatchId,
  galleryEnabled,
  filesEnabled = false,
  siteCounts,
  onClearInitialBatch,
  onOpenDetail,
}: HistoryPageProps) {
  const { lang, t, tCode } = useI18n();
  const [tab, setTab] = useState<HistoryTab>('tasks');

  // Task filters & pagination
  const [keyword, setKeyword] = useState('');
  const [batchId, setBatchId] = useState(initialBatchId ?? '');
  const sites = useSites();
  const [channel, setChannel] = useState<ChannelFilter>('all');
  const [site, setSite] = useState<SiteKey>('');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [sinceDate, setSinceDate] = useState('');
  const [untilDate, setUntilDate] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [accounts, setAccounts] = useState<AccountSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Task delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<TaskSummary | null>(null);

  // Account actions
  const [selectedAccounts, setSelectedAccounts] = useState<Set<number>>(new Set());
  const [updates, setUpdates] = useState<TaskEntryInput[] | null>(null);
  const [rangeRequest, setRangeRequest] = useState<TaskEntryInput | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [retryIds, setRetryIds] = useState<string[] | null>(null);
  const [stale, setStale] = useState(false);
  const [resetTarget, setResetTarget] = useState<AccountSource | null>(null);
  const [rangeTarget, setRangeTarget] = useState<AccountSource | null>(null);
  const [range, setRange] = useState(emptyRange);

  useEffect(() => {
    if (initialBatchId) {
      setBatchId(initialBatchId);
      setTab('tasks');
      setPage(1);
      onClearInitialBatch();
    }
  }, [initialBatchId, onClearInitialBatch]);

  const refresh = useLatestRequest(async (signal, silent: boolean = false) => {
    if (!silent) setLoading(true);
    try {
      if (tab === 'accounts') {
        const list = await api.listAccounts(signal);
        if (signal.aborted) return;
        setAccounts(list);
        const valid = new Set(list.map((a) => a.id));
        setSelectedAccounts((prev) => new Set([...prev].filter((id) => valid.has(id))));
      } else {
        const since = sinceDate ? new Date(sinceDate + 'T00:00:00') : null;
        const until = untilDate ? new Date(untilDate + 'T00:00:00') : null;
        if (until) until.setDate(until.getDate() + 1);
        const resp = await api.listTasks(
          {
            channel,
            keyword: keyword.trim() || undefined,
            batch_id: batchId.trim() || undefined,
            site: site || undefined,
            status: status || undefined,
            since: since ? since.getTime() / 1000 : undefined,
            until: until ? until.getTime() / 1000 : undefined,
            offset: (page - 1) * pageSize,
            limit: pageSize,
          },
          signal
        );
        if (signal.aborted) return;
        setTasks(resp.items);
        setTotal(resp.total);
        setPage(boundedPage(page, resp.total, pageSize));
      }
      setStale(false);
    } catch (err) {
      if (signal.aborted) return;
      setStale(true);
      if (!silent) setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });

  useEffect(() => {
    setTasks([]);
    void refresh();
  }, [tab, refresh, channel, batchId, keyword, page, pageSize, sinceDate, site, status, untilDate]);

  useForegroundPolling(() => refresh(true), 30000, true);

  const failedIds = tasks
    .filter(
      (task) =>
        task.status === 'failed' && (task.channel === 'files' ? filesEnabled : galleryEnabled)
    )
    .map((task) => task.id);
  const retryFailed = async () => {
    if (busy || !retryIds?.length) return;
    setBusy(true);
    setError(null);
    try {
      const { results } = await api.batchAction('retry', retryIds);
      const failed = results.filter((r) => r.error);
      setNotice(t('queue.batchDone', { ok: results.length - failed.length, fail: failed.length }));
      if (failed.length)
        setError(failed.map((r) => r.id.slice(0, 12) + ' · ' + tCode(r.error)).join(' / '));
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setRetryIds(null);
      setBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, page * pageSize);

  const resetFilters = () => {
    setKeyword('');
    setBatchId('');
    setChannel('all');
    setSite('');
    setStatus('');
    setSinceDate('');
    setUntilDate('');
    setPage(1);
  };

  const handleRetryTask = async (taskId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.taskAction(taskId, 'retry');
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!deleteTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteTask(deleteTarget.id);
      setDeleteTarget(null);
      setNotice(t('history.deletedNotice'));
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const eligibleSelectedIds = useMemo(
    () =>
      accounts
        .filter((a) => selectedAccounts.has(a.id) && a.last_success_until !== null)
        .map((a) => a.id),
    [accounts, selectedAccounts]
  );

  const prepareUpdates = (ids: number[]) => {
    if (ids.length > 100) {
      setError(t('accounts.overLimit'));
      return;
    }
    setUpdates(accountUpdates(ids));
    setSubmissionError(null);
  };

  const handleCheckUpdates = async () => {
    if (!updates?.length || busy) return;
    setBusy(true);
    setError(null);
    setSubmissionError(null);
    try {
      const { results } = await api.submitTasks(updates);
      const failures = results.flatMap((row, i) => {
        if (!row.error) return [];
        const id = updates[i].account_id;
        const handle = accounts.find((a) => a.id === id)?.handle;
        return ['@' + (handle ?? id) + ' (#' + id + ') · ' + tCode(row.error)];
      });
      setNotice(
        t('accounts.updateSubmitted', {
          ok: results.length - failures.length,
          fail: failures.length,
        })
      );
      if (failures.length) setError(failures.join(' / '));
      setUpdates(null);
      setSelectedAccounts(new Set());
      await refresh(true);
    } catch (err) {
      setSubmissionError(
        (err instanceof ApiError ? tCode(err.code) : tCode('network_error')) +
          ' ' +
          t('common.unknownReceipt')
      );
    } finally {
      setBusy(false);
    }
  };

  const closeRange = () => {
    setRangeTarget(null);
    setRangeRequest(null);
    setSubmissionError(null);
  };

  const handleRangeSubmit = async () => {
    if (!rangeTarget || busy) return;
    if (!rangeRequest && rangeIssue(range)) return;
    const entry =
      rangeRequest ?? accountRange(rangeTarget.id, range.start, range.end, range.timezone);
    setRangeRequest(entry);
    setBusy(true);
    setSubmissionError(null);
    setError(null);
    try {
      const {
        results: [row],
      } = await api.submitTasks([entry]);
      setRangeRequest(null);
      if (row.error) {
        setSubmissionError(tCode(row.error));
      } else {
        setNotice(t('accounts.updateSubmitted', { ok: 1, fail: 0 }));
        closeRange();
        await refresh(true);
      }
    } catch (err) {
      setSubmissionError(
        (err instanceof ApiError ? tCode(err.code) : tCode('network_error')) +
          ' ' +
          t('common.unknownReceipt')
      );
    } finally {
      setBusy(false);
    }
  };

  const handleContinueUnfinished = async (acc: AccountSource) => {
    if (!acc.unfinished_task_id || busy) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await api.getTask(acc.unfinished_task_id, 0, 1);
      if (detail.status === 'paused') {
        await api.taskAction(detail.id, 'resume');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else if (detail.status === 'failed' || detail.status === 'cooling_down') {
        await api.taskAction(detail.id, 'retry');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else {
        onOpenDetail(detail.id);
      }
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleResetAccount = async () => {
    if (!resetTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.resetAccount(resetTarget.id);
      setNotice(t('accounts.resetDone', { handle: resetTarget.handle }));
      setResetTarget(null);
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('history.title')}</h1>
        <RefreshButton loading={loading} onClick={() => void refresh()} />
      </div>

      {stale ? (
        <p className="task-error" role="status">
          {t('common.stale')}
        </p>
      ) : null}
      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <Tabs<HistoryTab>
        label={t('history.title')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'tasks', label: t('history.tabTasks') },
          {
            id: 'accounts',
            label: t('history.tabAccounts'),
            count: tab === 'accounts' && !loading && !stale ? accounts.length : undefined,
          },
        ]}
      >
        {tab === 'tasks' ? (
          <section className="tasks-card">
            <div className="tasks-toolbar">
              <div className="tasks-filter-field is-search">
                <label htmlFor="task-search">{t('history.filterSearch')}</label>
                <div className="tasks-search-box">
                  <Search size={14} aria-hidden="true" />
                  <input
                    id="task-search"
                    type="text"
                    value={keyword}
                    onChange={(e) => {
                      setKeyword(e.target.value);
                      setPage(1);
                    }}
                    placeholder={t('history.filterSearchPlaceholder')}
                  />
                  {keyword ? (
                    <button
                      type="button"
                      className="icon-button tasks-search-clear"
                      onClick={() => {
                        setKeyword('');
                        setPage(1);
                      }}
                      aria-label={t('common.clearSelection')}
                    >
                      <X size={13} />
                    </button>
                  ) : null}
                </div>
              </div>

              <label className="tasks-filter-field">
                <span>{t('history.filterBatch')}</span>
                <input
                  type="text"
                  value={batchId}
                  onChange={(e) => {
                    setBatchId(e.target.value);
                    setPage(1);
                  }}
                  placeholder={t('history.filterBatchPlaceholder')}
                />
              </label>

              <label className="tasks-filter-field">
                <span>{t('file.channel')}</span>
                <select
                  value={channel}
                  onChange={(e) => {
                    setChannel(e.target.value as ChannelFilter);
                    setSite('');
                    setPage(1);
                  }}
                >
                  <option value="all">{t('common.all')}</option>
                  <option value="gallery">{t('file.gallery')}</option>
                  <option value="files">{t('file.files')}</option>
                </select>
              </label>
              <label className="tasks-filter-field">
                <span>{t('history.filterSite')}</span>
                <select
                  disabled={channel === 'files'}
                  value={site}
                  onChange={(e) => {
                    setSite(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="">{t('common.all')}</option>
                  {visibleSites(
                    sites,
                    [
                      site,
                      ...tasks.flatMap((task) => (task.channel === 'gallery' ? [task.site] : [])),
                    ],
                    siteCounts
                  ).map(({ key, label }) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="tasks-filter-field">
                <span>{t('history.filterStatus')}</span>
                <select
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value as TaskStatus | '');
                    setPage(1);
                  }}
                >
                  <option value="">{t('common.all')}</option>
                  {ALL_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {t(`status.${st}`)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="tasks-filter-field is-date">
                <span>{t('history.filterSince')}</span>
                <input
                  type="date"
                  value={sinceDate}
                  onChange={(e) => {
                    setSinceDate(e.target.value);
                    setPage(1);
                  }}
                />
              </label>

              <label className="tasks-filter-field is-date">
                <span>{t('history.filterUntil')}</span>
                <input
                  type="date"
                  value={untilDate}
                  onChange={(e) => {
                    setUntilDate(e.target.value);
                    setPage(1);
                  }}
                />
              </label>

              <div className="tasks-toolbar-actions">
                {failedIds.length > 0 ? (
                  <button
                    type="button"
                    className="button"
                    disabled={busy || stale}
                    onClick={() => setRetryIds(failedIds)}
                  >
                    {t('history.retryPage', { count: failedIds.length })}
                  </button>
                ) : null}
                <button type="button" className="button" onClick={resetFilters}>
                  {t('history.resetFilters')}
                </button>
              </div>
            </div>

            {tasks.length === 0 ? (
              <Empty
                loading={loading}
                title={t(loading ? 'common.loading' : 'history.emptyTasks')}
              />
            ) : (
              <TaskTable label={t('history.tabTasks')}>
                <thead>
                  <tr>
                    <th>{t('queue.colTarget')}</th>
                    <th>{t('queue.colStatus')}</th>
                    <th>{t('queue.colProgress')}</th>
                    <th>{t('queue.colSave')}</th>
                    <th>{t('queue.colTime')}</th>
                    <th className="tasks-actions-cell">{t('queue.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((task) => {
                    const isTerminal =
                      task.status === 'completed' ||
                      task.status === 'failed' ||
                      task.status === 'cancelled';
                    return (
                      <tr
                        key={task.id}
                        className={task.status === 'failed' ? 'is-attention-row' : undefined}
                      >
                        <td data-label={t('queue.colTarget')}>
                          <TaskSource task={task} history />
                        </td>
                        <td data-label={t('queue.colStatus')}>
                          <StatusBadge status={task.status} />
                        </td>
                        <td data-label={t('queue.colProgress')}>
                          <TaskProgress task={task} />
                        </td>
                        <td data-label={t('queue.colSave')}>
                          <SaveTarget task={task} />
                        </td>
                        <td data-label={t('queue.colTime')} className="tasks-time-cell">
                          {formatShortTime(task.updated, lang)}
                        </td>
                        <td data-label={t('queue.colActions')} className="tasks-actions-cell">
                          <div className="dl-row-actions">
                            {task.status === 'failed' || task.status === 'cancelled' ? (
                              <button
                                type="button"
                                className="button"
                                disabled={
                                  busy ||
                                  !(task.channel === 'files' ? filesEnabled : galleryEnabled)
                                }
                                onClick={() => void handleRetryTask(task.id)}
                              >
                                <RotateCcw size={13} />
                                {t('queue.actionRetry')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="button"
                              onClick={() => onOpenDetail(task.id)}
                            >
                              {t('queue.actionDetail')}
                            </button>
                            {isTerminal ? (
                              <button
                                type="button"
                                className="button danger-text"
                                disabled={busy}
                                onClick={() => {
                                  setError(null);
                                  setDeleteTarget(task);
                                }}
                              >
                                <Trash2 size={13} />
                                {t('queue.actionDelete')}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </TaskTable>
            )}

            <div className="tasks-pagination">
              <div className="tasks-pagination-info">
                {t('history.paginationInfo', { start: startIdx, end: endIdx, total })}
              </div>
              <div className="tasks-pagination-controls">
                <label className="tasks-pagesize-label">
                  <span>{t('history.pageSize')}</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                  >
                    <option value={10}>10</option>
                    <option value={20}>20</option>
                    <option value={50}>50</option>
                  </select>
                </label>
                <div className="tasks-page-buttons">
                  <button
                    type="button"
                    className="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    {t('history.prevPage')}
                  </button>
                  <span className="tasks-page-indicator">
                    {page} / {totalPages}
                  </span>
                  <button
                    type="button"
                    className="button"
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    {t('history.nextPage')}
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : (
          <section className="tasks-card">
            {selectedAccounts.size > 0 ? (
              <div className="dl-batch-bar">
                <div className="dl-batch-bar-left">
                  <strong>{t('common.selectedCount', { count: selectedAccounts.size })}</strong>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setSelectedAccounts(new Set())}
                  >
                    {t('common.clearSelection')}
                  </button>
                </div>
                <div className="dl-batch-bar-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !galleryEnabled || eligibleSelectedIds.length === 0}
                    onClick={() => prepareUpdates(eligibleSelectedIds)}
                  >
                    <RefreshCw size={13} />
                    {t('accounts.batchCheckUpdates', { count: eligibleSelectedIds.length })}
                  </button>
                </div>
              </div>
            ) : null}

            {accounts.length === 0 ? (
              <Empty
                loading={loading}
                title={t(loading ? 'common.loading' : 'accounts.empty')}
                hint={loading ? undefined : t('accounts.emptyHint')}
              />
            ) : (
              <TaskTable label={t('history.tabAccounts')}>
                <thead>
                  <tr>
                    <th className="dl-checkbox-cell">
                      <label className="tasks-select-all">
                        <input
                          type="checkbox"
                          checked={accounts.length > 0 && selectedAccounts.size === accounts.length}
                          onChange={() =>
                            setSelectedAccounts((prev) =>
                              prev.size === accounts.length
                                ? new Set()
                                : new Set(accounts.map((a) => a.id))
                            )
                          }
                          aria-label={t('common.selectAll')}
                        />
                        <span>{t('common.selectAll')}</span>
                      </label>
                    </th>
                    <th>{t('accounts.colAccount')}</th>
                    <th>{t('accounts.colTarget')}</th>
                    <th>{t('accounts.colLastCheck')}</th>
                    <th>{t('accounts.colLatestCounts')}</th>
                    <th>{t('accounts.colUnfinished')}</th>
                    <th className="tasks-actions-cell">{t('accounts.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((acc) => (
                    <tr key={acc.id}>
                      <td className="dl-checkbox-cell">
                        <input
                          type="checkbox"
                          checked={selectedAccounts.has(acc.id)}
                          onChange={() =>
                            setSelectedAccounts((prev) => {
                              const next = new Set(prev);
                              if (next.has(acc.id)) next.delete(acc.id);
                              else next.add(acc.id);
                              return next;
                            })
                          }
                          aria-label={`@${acc.handle}`}
                        />
                      </td>
                      <td data-label={t('accounts.colAccount')}>
                        <div className="tasks-path-main">@{acc.handle}</div>
                        <div className="tasks-path-sub">
                          <code>ID: {acc.author}</code>
                        </div>
                      </td>
                      <td data-label={t('accounts.colTarget')}>
                        <details className="tasks-account-path">
                          <summary title={`galleries/${acc.target}`}>
                            <code>galleries/{acc.target}</code>
                            <span>{t('accounts.colTarget')}</span>
                          </summary>
                          <code>galleries/{acc.target}</code>
                        </details>
                        <div className="tasks-tag-row">
                          {acc.media.map((m) => (
                            <span key={m} className="tasks-mini-tag">
                              {t(`media.${m}`)}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td data-label={t('accounts.colLastCheck')} className="tasks-time-cell">
                        {acc.last_success_until
                          ? formatTimestamp(acc.last_success_until, lang)
                          : t('accounts.neverChecked')}
                      </td>
                      <td data-label={t('accounts.colLatestCounts')} className="tasks-num-cell">
                        {t('accounts.countsSummary', acc.latest_counts)}
                      </td>
                      <td data-label={t('accounts.colUnfinished')} className="tasks-num-cell">
                        {acc.unfinished}
                      </td>
                      <td data-label={t('accounts.colActions')} className="tasks-actions-cell">
                        <div className="dl-row-actions">
                          {acc.unfinished > 0 && acc.unfinished_task_id ? (
                            <button
                              type="button"
                              className="button"
                              disabled={busy || !galleryEnabled}
                              onClick={() => void handleContinueUnfinished(acc)}
                            >
                              <Play size={13} />
                              {t('accounts.actionContinue')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              if (acc.last_success_until === null) {
                                setError(t('accounts.needFullScan'));
                                return;
                              }
                              prepareUpdates([acc.id]);
                            }}
                          >
                            <RefreshCw size={13} />
                            {t('accounts.actionCheckUpdate')}
                          </button>
                          <button
                            type="button"
                            className="button"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              setSubmissionError(null);
                              setRangeTarget(acc);
                              setRange(emptyRange(range.timezone));
                            }}
                          >
                            <CalendarRange size={13} />
                            {t('accounts.actionRange')}
                          </button>
                          <button
                            type="button"
                            className="button danger-text"
                            disabled={busy || acc.unfinished > 0}
                            onClick={() => {
                              setError(null);
                              setResetTarget(acc);
                            }}
                          >
                            {t('accounts.actionReset')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TaskTable>
            )}
          </section>
        )}
      </Tabs>

      <ConfirmModal
        open={retryIds !== null}
        title={t('queue.batchRetry')}
        description={t('queue.batchConfirmDesc', {
          count: retryIds?.length ?? 0,
          action: t('queue.actionRetry'),
        })}
        busy={busy}
        onConfirm={() => void retryFailed()}
        onClose={() => setRetryIds(null)}
      />

      <ConfirmModal
        open={deleteTarget !== null}
        error={error}
        title={t('history.deleteConfirmTitle')}
        description={t('history.deleteConfirmDesc')}
        confirmLabel={t('common.delete')}
        danger
        busy={busy}
        onConfirm={() => void handleDeleteTask()}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        open={updates !== null}
        error={submissionError}
        title={t('accounts.updateConfirmTitle')}
        description={t('accounts.updateConfirmDesc', { count: updates?.length ?? 0 })}
        busy={busy}
        onConfirm={() => void handleCheckUpdates()}
        onClose={() => {
          setUpdates(null);
          setSubmissionError(null);
        }}
      />

      <ConfirmModal
        open={resetTarget !== null}
        error={error}
        title={t('accounts.resetConfirmTitle')}
        description={t('accounts.resetConfirmDesc', { handle: resetTarget?.handle ?? '' })}
        confirmLabel={t('common.reset')}
        danger
        busy={busy}
        onConfirm={() => void handleResetAccount()}
        onClose={() => setResetTarget(null)}
      />

      <Modal
        open={rangeTarget !== null}
        title={t('accounts.rangeTitle', { handle: rangeTarget?.handle ?? '' })}
        description={t('accounts.rangeDesc')}
        busy={busy}
        onClose={closeRange}
        footer={
          <>
            <button type="button" className="button" onClick={closeRange} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void handleRangeSubmit()}
              disabled={busy || (!rangeRequest && !!rangeIssue(range))}
            >
              {rangeRequest && !busy ? t('common.retrySubmission') : t('accounts.rangeSubmit')}
            </button>
          </>
        }
      >
        <ErrorMessage message={submissionError} />
        <fieldset className="range-backfill" disabled={busy || !!rangeRequest}>
          <TimezoneField
            value={range.timezone}
            onChange={(timezone) => {
              setSubmissionError(null);
              setRange({ ...range, timezone });
            }}
          />
          <DateRangeFields
            range={range}
            onChange={(patch) => {
              setSubmissionError(null);
              setRange({ ...range, ...patch });
            }}
          />
        </fieldset>
      </Modal>
    </div>
  );
}
